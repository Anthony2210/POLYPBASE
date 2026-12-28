// From frontend/: node --test scripts/qa-reading-comment-browser.mjs
// Set POLYPBASE_BROWSER_FIREFOX=1 to run the same checks in Firefox too.
// Renders synthetic comments with the real ReadingComment and app styles,
// then asserts every clamped comment fills its second line: the visible text
// reaches line 2, the "Voir plus" control sits on line 2, a cut inside a long
// word leaves no more than a few characters free, and no cut splits a
// grapheme.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { chromium, firefox } from 'playwright';
import { createServer } from 'vite';

const specimenPath = '/scripts/fixtures/reading-comment.html';
const widths = [1000, 640, 360];
const insideWordCases = new Set([
  'short-word-url',
  'sentence-long-word',
  'japanese-early-space',
  'emoji-cut',
]);
const engines = [
  ['Chromium', chromium],
  ...(process.env.POLYPBASE_BROWSER_FIREFOX === '1'
    ? [['Firefox', firefox]]
    : []),
];
let vite, server, cacheDir, origin;

before(async () => {
  cacheDir = await mkdtemp(join(tmpdir(), 'polypbase-comment-qa-'));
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
});

after(async () => {
  await vite?.close();
  if (server?.listening) {
    await new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
  if (cacheDir) await rm(cacheDir, { recursive: true, force: true });
});

function launch(engine) {
  return engine === firefox
    ? firefox.launch({
        proxy: { server: 'http://127.0.0.1:1', bypass: '127.0.0.1' },
      })
    : chromium.launch({
        args: [
          '--disable-background-networking',
          '--proxy-server=http://127.0.0.1:1',
        ],
      });
}

// Line boxes of the visible prefix and the control, measured in the page.
function readLayout(section) {
  return section.evaluate((node) => {
    const text = node.querySelector('p');
    const visible = text.querySelector(':scope > [aria-hidden="true"]');
    const more = text.querySelector('button');
    const full = text.querySelector('.sr-only')?.textContent ?? '';
    const style = getComputedStyle(text);
    const line = Number.parseFloat(style.lineHeight);
    const box = text.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(visible);
    const tops = [
      ...new Set(
        [...range.getClientRects()]
          .filter((rect) => rect.width > 0)
          .map((rect) => Math.round((rect.top - box.top) / line)),
      ),
    ];
    const moreBox = more?.getBoundingClientRect();
    const prefix = visible.textContent;
    const boundaries = new Set(
      [
        ...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(
          full,
        ),
      ].map(({ index }) => index),
    );
    return {
      clamped: text.hasAttribute('data-clamped'),
      full,
      prefix,
      lines: Math.round(box.height / line),
      textLines: tops,
      moreLine: moreBox
        ? Math.round((moreBox.top - box.top) / line)
        : undefined,
      free: moreBox ? box.right - moreBox.right : undefined,
      fontSize: Number.parseFloat(style.fontSize),
      onGraphemeBoundary:
        full.startsWith(prefix) &&
        (boundaries.has(prefix.length) || prefix.length === full.length),
    };
  });
}

for (const [engineName, engine] of engines) {
  test(`${engineName} reading comments fill the second line when clamped`, async (t) => {
    const browser = await launch(engine);
    const context = await browser.newContext({
      viewport: { width: 1280, height: 900 },
      reducedMotion: 'reduce',
      serviceWorkers: 'block',
    });
    const errors = [];
    t.after(async () => {
      await context.close();
      await browser.close();
    });
    await context.route('**/*', (route) => {
      const url = new URL(route.request().url());
      if (url.origin === origin) return route.continue();
      return route.abort();
    });
    const page = await context.newPage();
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text());
    });
    page.setDefaultTimeout(15_000);
    await page.goto(`${origin}${specimenPath}?widths=${widths.join(',')}`);
    await page
      .getByRole('heading', { name: 'Reading comment specimen' })
      .waitFor();
    await page.evaluate(() => document.fonts.ready);

    const sections = page.locator('section[data-case]');
    const count = await sections.count();
    assert.equal(count, widths.length * 5);
    for (let index = 0; index < count; index += 1) {
      const section = sections.nth(index);
      const name = await section.getAttribute('data-case');
      const width = await section.getAttribute('data-width');
      const label = `${engineName} ${name} at ${width}px`;
      // Let a resize-triggered measure settle before reading.
      await section
        .locator('p[data-clamped] button')
        .waitFor({ timeout: 5_000 })
        .catch(() => assert.fail(`${label} never clamped`));
      const layout = await readLayout(section);
      assert.ok(layout.clamped, `${label} is clamped`);
      assert.equal(layout.lines, 2, `${label} paragraph height in lines`);
      assert.deepEqual(layout.textLines, [0, 1], `${label} text uses line 2`);
      assert.equal(layout.moreLine, 1, `${label} control on line 2`);
      assert.ok(layout.free >= -1, `${label} control inside the paragraph`);
      assert.ok(layout.onGraphemeBoundary, `${label} cut on a grapheme`);
      if (insideWordCases.has(name)) {
        assert.ok(
          layout.free < 2.5 * layout.fontSize,
          `${label} leaves ${layout.free}px free on line 2`,
        );
      } else {
        assert.match(
          layout.full.slice(layout.prefix.length),
          /^\s/u,
          `${label} cuts between words`,
        );
      }
      if (name === 'short-word-url')
        assert.ok(
          layout.prefix.startsWith('Voir https://example.test/'),
          `${label} keeps the URL start: ${layout.prefix}`,
        );
    }

    // The control is phrasing content and its dialog is portaled out.
    const first = sections.first();
    await first.getByRole('button', { name: 'Voir plus' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.waitFor();
    assert.equal(
      await dialog.evaluate((node) => node.parentElement === document.body),
      true,
    );
    assert.equal(
      await first.evaluate(
        (node) => node.querySelector('p div, p p, p section') === null,
      ),
      true,
    );
    assert.deepEqual(errors, [], 'Uncaught browser errors');
  });
}
