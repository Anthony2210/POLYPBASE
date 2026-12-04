import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { build, preview } from 'vite';

export async function captureStyleguide(root, output) {
  const dist = await mkdtemp(join(tmpdir(), 'polypbase-styleguide-'));
  let server;
  let browser;
  try {
    await build({
      root,
      mode: 'labo-qa',
      envDir: false,
      build: { outDir: dist, emptyOutDir: false },
      logLevel: 'warn',
    });
    // Static Vite preview only; do not inherit the application's API proxy.
    server = await preview({
      configFile: false,
      root,
      envDir: false,
      build: { outDir: dist },
      preview: { host: '127.0.0.1', port: 0 },
    });
    const { port } = server.httpServer.address();
    const base = `http://127.0.0.1:${port}`;
    browser = await chromium.launch();
    for (const [width, height, hasTouch] of [
      [1440, 1000, false],
      [768, 600, true],
      [390, 844, true],
    ]) {
      const context = await browser.newContext({
        viewport: { width, height },
        hasTouch,
        serviceWorkers: 'block',
      });
      const issues = [];
      try {
        await context.route('**/*', (route) => {
          const url = new URL(route.request().url());
          if (
            url.origin === base &&
            (url.pathname === '/styleguide' ||
              url.pathname.startsWith('/assets/') ||
              url.pathname === '/favicon.ico')
          ) {
            return route.continue();
          }
          issues.push(`Unexpected request: ${url.href}`);
          return route.abort();
        });
        const page = await context.newPage();
        page.on('pageerror', (error) => issues.push(error.message));
        page.on('console', (message) => {
          if (message.type() === 'error') issues.push(message.text());
        });
        await page.goto(`${base}/styleguide`);
        for (const theme of ['light', 'dark']) {
          const guide = page.locator(`main[data-theme="labo-${theme}"]`);
          await guide
            .getByRole('heading', { name: 'Labo net styleguide' })
            .waitFor();
          const count = guide.getByRole('textbox', { name: 'Recorded count' });
          assert.equal(await count.inputValue(), '0');
          for (const label of await guide.locator('label').all()) {
            assert.equal(
              await label.evaluate(
                (element) => getComputedStyle(element).color,
              ),
              await guide.evaluate(
                (element) => getComputedStyle(element).color,
              ),
              `Measurement labels must use the themed text color in ${theme}`,
            );
          }
          assert.equal(
            await guide
              .getByRole('textbox', { name: 'No reading' })
              .inputValue(),
            '',
          );
          assert.equal(
            await count.evaluate((input) => input.offsetHeight),
            hasTouch ? 48 : 40,
          );
          assert(
            await page.evaluate(
              () => document.documentElement.scrollWidth <= innerWidth,
            ),
            `Horizontal overflow at ${width}px`,
          );
          await page.keyboard.press('Tab');
          const lightLink = guide.getByRole('link', { name: 'Light' });
          assert(
            await lightLink.evaluate(
              (link) =>
                document.activeElement === link &&
                getComputedStyle(link).outlineStyle === 'solid',
            ),
            'Keyboard focus ring is missing',
          );
          await page.evaluate(() => document.fonts.ready.then(() => undefined));
          const file = `${width}-labo-${theme}.png`;
          await page.screenshot({ path: join(output, file), fullPage: true });
          console.log(`Recorded ${file}`);
          await guide.locator('summary').click();
          await guide.getByRole('table').waitFor();
          assert(
            await page.evaluate(
              () => document.documentElement.scrollWidth <= innerWidth,
            ),
            `Expanded contrast table overflows at ${width}px`,
          );
          if (theme === 'light')
            await guide.getByRole('link', { name: 'Dark' }).click();
        }
        assert.deepEqual(issues, []);
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser?.close();
    await server?.close();
    await rm(dist, { recursive: true, force: true, maxRetries: 5 });
  }
}
