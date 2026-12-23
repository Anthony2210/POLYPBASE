const labelSearch = '.labels-page input[type="search"]';
const labelReady = '.labels-page .label-species-group';

export async function capturePrintCases({ page, capture, capturePage, go }) {
  const physicalLabel = page.locator(
    '.qr-label-print-sheet.qr-label-print-svg',
  );
  await page.emulateMedia({ media: 'print' });
  try {
    await physicalLabel.waitFor();
    const size = await physicalLabel.evaluate(async (label) => {
      await label.decode();
      const { width, height } = label.getBoundingClientRect();
      return { width, height };
    });
    if (
      Math.abs(size.width - (41 * 96) / 25.4) > 0.1 ||
      Math.abs(size.height - (28 * 96) / 25.4) > 0.1
    ) {
      throw new Error(
        `Unexpected native QR print dimensions: ${JSON.stringify(size)}`,
      );
    }
    await capture('qr-label-native-print');
  } finally {
    await page.emulateMedia({ media: 'screen' });
  }

  await go('/labels', labelReady);
  await page.locator(labelSearch).fill('DEMO-VOL');
  const rows = page.locator('.label-box-row:visible');
  await rows.nth(1).waitFor();
  for (const row of await rows.all()) await row.getByRole('checkbox').check();
  await page.evaluate(() => {
    const open = window.open.bind(window);
    window.open = (...args) => {
      const popup = open(...args);
      if (popup)
        popup.print = () => {
          popup.document.documentElement.dataset.printReady = 'true';
        };
      return popup;
    };
  });
  const [popup] = await Promise.all([
    page.waitForEvent('popup'),
    page.locator('.label-selection-print').click(),
  ]);
  try {
    await popup.setViewportSize(page.viewportSize());
    await popup.emulateMedia({ media: 'print' });
    await popup
      .locator('html[data-print-ready="true"]')
      .waitFor({ state: 'attached' });
    const stock = await popup.locator('.label').evaluateAll((labels) =>
      labels.map((label) => {
        const qr = label.querySelector('.label-qr img');
        const band = label.querySelector('.label-main');
        const { width, height } = label.getBoundingClientRect();
        const qrBox = qr.getBoundingClientRect();
        return {
          width,
          height,
          qrWidth: qrBox.width,
          qrHeight: qrBox.height,
          decoded: qr.complete && qr.naturalWidth > 0,
          separatesText: qrBox.right <= band.getBoundingClientRect().left,
        };
      }),
    );
    const near = (px, mm) => Math.abs(px - (mm * 96) / 25.4) < 0.1;
    if (
      stock.length !== 2 ||
      stock.some(
        ({ width, height, qrWidth, qrHeight, decoded, separatesText }) =>
          !near(width, 41) ||
          !near(height, 28) ||
          !near(qrWidth, 25) ||
          !near(qrHeight, 25) ||
          !decoded ||
          !separatesText,
      )
    )
      throw new Error(
        `Unexpected popup print geometry: ${JSON.stringify(stock)}`,
      );
    await capturePage('label-sheet-print', popup);
    const pdf = await popup.pdf({ preferCSSPageSize: true });
    const pages = (pdf.toString('latin1').match(/\/Type \/Page\b/g) ?? [])
      .length;
    if (pages !== 2)
      throw new Error(`Expected two physical PDF pages, got ${pages}`);
  } finally {
    await popup.close();
  }
  const confirmation = page.getByRole('dialog');
  await confirmation.waitFor();
  await capture('label-print-confirmation');
  await confirmation.getByRole('button', { name: 'Non', exact: true }).click();
  await confirmation.waitFor({ state: 'detached' });
  await page.locator('.label-selection-clear').click();
  await page
    .locator('.label-box-row.is-selected')
    .waitFor({ state: 'detached' });
}

export async function captureStateCases({
  page,
  go,
  capture,
  width,
  hasTouch,
}) {
  await go('/labels', labelReady);
  const search = page.locator(labelSearch);
  await search.fill('DEMO-VOL');
  const row = page.locator('.label-box-row:visible').first();
  const checkbox = row.getByRole('checkbox');
  await checkbox.waitFor();
  if (!hasTouch) {
    await row.hover();
    await capture('labels-row-hover');
    await page.mouse.move(0, 0);
  }
  await checkbox.press('Shift+Tab');
  await page.keyboard.press('Tab');
  await checkbox.and(page.locator(':focus-visible')).waitFor();
  await capture('labels-checkbox-focus');
  await checkbox.check();
  await row.and(page.locator('.is-selected')).waitFor();
  await capture('labels-selected');
  await page.locator('.label-selection-clear').click();
  await page
    .locator('.label-box-row.is-selected')
    .waitFor({ state: 'detached' });
  await search.fill('no-matching-demo-label');
  await page.locator('.labels-empty').waitFor();
  await capture('labels-empty');

  const collection = (url) =>
    url.pathname === '/api/boxes/' && !url.searchParams.has('q');
  const abort = (route) => route.abort('failed');
  await page.route(collection, abort);
  try {
    await go('/labels', '.login-notice[role="alert"], section[role="alert"]');
    await capture('labels-network-error');
  } finally {
    await page.unroute(collection, abort);
  }
  await page.getByRole('button', { name: 'Réessayer' }).click();
  await page.locator(labelReady).first().waitFor();

  await go('/overview', '.overview-page');
  if (width === 390) {
    await page
      .locator('[data-navigation="phone"] [aria-current="page"]')
      .waitFor();
    await capture('phone-bottom-bar');
  } else if (hasTouch) {
    await page
      .locator('[data-navigation="rail"] [aria-current="page"]')
      .waitFor();
    await capture('tablet-rail');
  }
}
