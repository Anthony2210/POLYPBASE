const boxIdentity = '.box-sheet-identity';
const zoneIdentity = '.zone-sheet-title';
const home = '.pilotage-flow';
const volumeBox = 'DEMO-VOL-0001';
const inactiveBox = 'CAN-1.001-LAB';
const unmeasuredThisWeek = 'AAU-1.002-ATL';

// The visual harness uses the French locale and the unmodified synthetic seed.
const boxActions = {
  move: ['Déplacer', '.move-trigger', '.move-modal'],
  subculture: ['Repiquer', '.subculture-trigger', '.subculture-modal'],
  deactivate: [
    'Désactiver le suivi',
    '.archive-box-trigger',
    '.box-lifecycle-modal',
  ],
  reactivate: [
    'Réactiver le suivi',
    '.activate-box-trigger',
    '.box-lifecycle-modal',
  ],
};

const pathForBox = (code) => `/boxes/${encodeURIComponent(code)}`;

async function frame(locator) {
  await locator.waitFor();
  await locator.evaluate((element) => {
    element.scrollIntoView({ block: 'center', inline: 'nearest' });
  });
}

async function openBoxAction(page, layout, action) {
  const [name, desktopTrigger, dialogSelector] = boxActions[action];
  if (layout === 'phone') {
    await page.locator('.box-header-tools .row-action-menu-trigger').click();
    await page
      .locator('.row-action-menu[role="menu"]')
      .getByRole('menuitem', { name, exact: true })
      .click();
  } else if (action === 'deactivate') {
    // Desktop and tablet keep deactivation behind the more-actions menu.
    await page.locator('.box-header-more .row-action-menu-trigger').click();
    await page
      .locator('.row-action-menu[role="menu"]')
      .getByRole('menuitem', { name, exact: true })
      .click();
  } else if (layout === 'tablet') {
    await page
      .locator('.box-header-actions')
      .getByRole('button', { name, exact: true })
      .click();
  } else {
    await page.locator(desktopTrigger).click();
  }
  const dialog = page.locator(dialogSelector);
  await dialog.waitFor();
  return dialog;
}

async function assertDialogScrolling(dialog) {
  const result = await dialog.evaluate((shell) => {
    const body = shell.querySelector('.box-dialog-body');
    const footer = shell.querySelector('.box-dialog-actions');
    const top = body.scrollTop;
    const footerTop = footer.getBoundingClientRect().top;
    const overflowing = body.scrollHeight > body.clientHeight + 1;
    body.scrollTop = body.scrollHeight;
    const scrolls = body.scrollTop !== top;
    const footerStays = footer.getBoundingClientRect().top === footerTop;
    body.scrollTop = top;
    return {
      shell: getComputedStyle(shell).overflowY,
      body: getComputedStyle(body).overflowY,
      footerStays,
      canReachEnd: !overflowing || scrolls,
      nestedScrollers: Array.from(body.querySelectorAll('*'))
        .filter((el) => {
          return (
            el.scrollHeight > el.clientHeight + 1 &&
            /^(auto|scroll)$/.test(getComputedStyle(el).overflowY) &&
            !(
              el instanceof HTMLTextAreaElement ||
              el instanceof HTMLSelectElement ||
              el instanceof HTMLInputElement
            )
          );
        })
        .map((el) => el.className),
    };
  });
  if (
    result.shell !== 'hidden' ||
    result.body !== 'auto' ||
    !result.footerStays ||
    !result.canReachEnd ||
    result.nestedScrollers.length
  ) {
    throw new Error(
      `Unexpected dialog scroll behavior: ${JSON.stringify(result)}`,
    );
  }
}

async function captureBoxCases({ page, goBox, capture, layout }) {
  for (const action of ['move', 'subculture', 'deactivate', 'reactivate']) {
    const reactivating = action === 'reactivate';
    await goBox(reactivating ? pathForBox(inactiveBox) : undefined, {
      waitForQrImage: !reactivating,
    });
    const dialog = await openBoxAction(page, layout, action);
    if (action === 'subculture') {
      await dialog
        .locator('.quantitative-subculture-child-heading h4 span')
        .filter({ hasText: /\w/u })
        .waitFor();
    }
    await capture(`box-${action}-dialog`);
    if (action === 'move' || action === 'subculture')
      await assertDialogScrolling(dialog);
  }

  await goBox();
  const weekdaySelect = page.locator('.box-planned-weekday-select');
  await weekdaySelect.focus();
  await capture('box-planned-weekday-select');

  await goBox();
  await page.locator('.box-sheet-identity button.dna-validation-badge').click();
  await page.locator('[aria-modal="true"][id$="-editor"]').waitFor();
  await capture('box-dna-evidence-dialog');

  await goBox();
  const detailsTab = page.getByRole('tab', { name: 'Détails', exact: true });
  if (await detailsTab.count()) {
    await detailsTab.click();
    await page.getByRole('table', { name: 'Historique de la boîte' }).waitFor();
    await capture('box-details-history');
  } else {
    // The pixel harness also runs against older reference builds.
    await page
      .getByRole('button', { name: 'Voir détails', exact: true })
      .click();
    await page
      .locator('.measurement-history-modal .measurement-history-table')
      .waitFor();
    await capture('box-details-history');
  }

  // The pinned date falls in a seeded weekly record for the volume box, but
  // not in one for AAU-1.002-ATL. Both editors are inline on every layout.
  await goBox();
  await page
    .locator('.last-reading-card .measurement-summary-edit-button')
    .click();
  await frame(
    page.locator(
      '.measurement-form-section.is-expanded:has(#measurement-polyps)',
    ),
  );
  await capture('box-measurement-edit');

  await goBox(pathForBox(unmeasuredThisWeek));
  await frame(
    page.locator('.measurement-form-section:has(#measurement-polyps)'),
  );
  await capture('box-measurement-create');
}

async function captureZoneCases({
  page,
  go,
  capture,
  layout,
  zoneId,
  goToProbeChart,
  activate,
}) {
  const zonePath = `/zones/${zoneId}`;
  async function openLocationEntry(name, legacyName) {
    const entry = page.getByRole('button', { name: 'Saisir', exact: true });
    const legacy = page.getByRole('button', { name: legacyName, exact: true });
    await entry.or(legacy).waitFor();
    if (await entry.isVisible()) {
      await activate(entry);
      await activate(page.getByRole('menuitem', { name, exact: true }));
    } else await activate(legacy);
  }
  for (const [mode, name] of [
    ['create', 'Ajouter un relevé de salinité'],
    ['edit', 'Modifier la mesure de salinité'],
  ]) {
    await go(zonePath, zoneIdentity);
    await openLocationEntry('Salinité', 'Saisir une salinité');
    if (mode === 'edit')
      await page.getByRole('button', { name, exact: true }).click();
    await page.mouse.move(0, 0);
    await frame(
      page.getByRole('dialog', {
        name: mode === 'edit' ? name : 'Saisir une salinité',
        exact: true,
      }),
    );
    await capture(`zone-salinity-${mode}`);
  }

  await goToProbeChart();
  const probeRangeButton = page.locator('.zone-probe-range-button');
  await frame(probeRangeButton);
  await probeRangeButton.click();
  await page.locator('.zone-probe-range-popover').waitFor();
  await capture('zone-probe-range-dialog');

  await go(zonePath, zoneIdentity);
  await page
    .locator('.zone-page header')
    .getByRole('button', { name: 'Plus d’actions', exact: true })
    .click();
  await page
    .getByRole('menuitem', { name: 'Voir les boîtes', exact: true })
    .click();
  const previewLink = page
    .locator('.zone-page')
    .getByRole('link', { name: volumeBox, exact: true });
  await previewLink.waitFor({ state: 'attached' });
  await capture('zone-box-list');
  await previewLink.scrollIntoViewIfNeeded();
  await previewLink.focus();
  await page.locator('.box-tracking-preview .bio-trend-svg').waitFor();
  await capture('zone-box-tracking-preview');

  if (layout === 'desktop') {
    await go('/zones', '.zone-overview-shell');
  } else {
    await go('/', home);
    const locations =
      layout === 'phone'
        ? page.locator('[data-navigation="phone"]').getByRole('button', {
            name: 'Emplacements',
            exact: true,
          })
        : page.locator('[data-navigation="rail"]').getByRole('button', {
            name: 'Emplacements',
            exact: true,
          });
    const failedResponses = [];
    const pageErrors = [];
    const recordResponse = (response) => {
      if (response.status() >= 400) {
        failedResponses.push(
          `${response.status()} ${new URL(response.url()).pathname}`,
        );
      }
    };
    const recordPageError = (error) => pageErrors.push(error.message);
    if (layout === 'tablet') {
      page.on('response', recordResponse);
      page.on('pageerror', recordPageError);
    }
    try {
      await activate(locations);
      if (layout === 'tablet')
        await locations.and(page.locator('[aria-current="page"]')).waitFor();
      await page.locator('.zone-overview-shell').waitFor();
    } catch (error) {
      const message = ((await page.locator('body').textContent()) ?? '').slice(
        0,
        1000,
      );
      throw new Error(
        `Zone tab did not render at ${page.url()}: ${message}; ` +
          `failed responses: ${failedResponses.join(', ') || 'none'}; ` +
          `page errors: ${pageErrors.join(' | ') || 'none'}`,
        { cause: error },
      );
    } finally {
      if (layout === 'tablet') {
        page.off('response', recordResponse);
        page.off('pageerror', recordPageError);
      }
    }
  }
  // The volume zone has recent probe readings; Cabinet 10 C has manual probes.
  await activate(
    page
      .locator('.zone-overview-shell')
      .getByRole('button')
      .filter({
        has: page.getByText('Cabinet 10 C', { exact: true }),
      }),
  );
  await openLocationEntry('Température', 'Saisir une température');
  await page
    .getByRole('dialog', { name: 'Saisir une température', exact: true })
    .waitFor();
  await capture('zone-temperature-dialog');
}

async function captureScannerCases({ page, go, capture, layout, activate }) {
  if (layout === 'desktop') return;

  if (layout === 'phone') {
    await go('/', home);
    const inline = page.locator('.phone-lookup-panel');
    await activate(inline.getByRole('tab', { name: 'QR code', exact: true }));
    await inline.locator('.scanner-placeholder').waitFor();
    await capture('phone-scanner-idle');
  }

  await go('/', home);
  // Reject on this document only, before the auto-start scanner can request a
  // device or surface a browser permission prompt. A full load removes the stub.
  await page.evaluate(() => {
    Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {
      configurable: true,
      value: async () => {
        throw new DOMException('No camera in visual QA', 'NotAllowedError');
      },
    });
  });
  const phone = layout === 'phone';
  await activate(
    page.locator(
      phone
        ? '[data-navigation="phone"] button[aria-label="Recherche ou scan"]'
        : '.is-tablet-rail .tablet-qr-action',
    ),
  );
  const scanner = page.locator(
    phone ? '.qr-search-modal' : '.tablet-scanner-modal',
  );
  await scanner
    .locator('.scanner-status')
    .getByText('Impossible d’ouvrir la caméra.', { exact: true })
    .waitFor();
  await capture(phone ? 'phone-scanner-failure' : 'tablet-scanner-failure');

  if (phone) {
    await scanner.locator('input[type="search"]').fill(volumeBox);
    const result = scanner.getByRole('option').filter({
      has: page.getByText(volumeBox, { exact: true }),
    });
    await result.waitFor();
    await capture('phone-scanner-search-result');
    const boxUrl = new URL(pathForBox(volumeBox), page.url()).href;
    await activate(result);
    await page.waitForURL(boxUrl);
    await page.locator(boxIdentity).waitFor();
    await scanner.waitFor({ state: 'hidden' });
  }
}

/** Capture lab UI against the authenticated demo admin fixture without submitting drafts. */
export async function captureLabCases({
  page,
  go,
  capture,
  width,
  hasTouch,
  zoneId,
  goToProbeChart,
  waitForImage,
}) {
  await go('/', home);
  const layout = (await page.locator('[data-navigation="phone"]').isVisible())
    ? 'phone'
    : (await page.locator('.is-tablet-rail').isVisible())
      ? 'tablet'
      : 'desktop';
  const activate = (locator) => (hasTouch ? locator.tap() : locator.click());
  const goBox = async (
    path = pathForBox(volumeBox),
    { waitForQrImage = true } = {},
  ) => {
    const [access] = await Promise.all([
      page.waitForResponse(
        (response) =>
          response.request().method() === 'POST' &&
          /^\/api\/boxes\/\d+\/access\/$/.test(
            new URL(response.url()).pathname,
          ),
      ),
      go(path, boxIdentity),
    ]);
    if (!access.ok())
      throw new Error(`Box access logging failed: ${access.status()}`);
    if (layout !== 'phone' && waitForQrImage)
      await waitForImage(page, '.box-hero-qr img');
  };

  try {
    const phone = layout === 'phone';
    await activate(
      page.locator(phone ? '.create-box-toggle' : '.pilotage-create-action'),
    );
    const form = page.locator('form.create-box-form');
    await form.locator('.strain-picker input[role="combobox"]').waitFor();
    await form
      .locator(`.create-box-location-field option[value="${zoneId}"]`)
      .waitFor({ state: 'attached' });
    if (phone) await frame(form);
    await capture(phone ? 'box-create-inline' : 'box-create-dialog');

    await captureBoxCases({ page, goBox, capture, layout });
    await captureZoneCases({
      page,
      go,
      capture,
      layout,
      zoneId,
      goToProbeChart,
      activate,
    });
    await captureScannerCases({ page, go, capture, layout, activate });
    await go('/', home);
  } catch (error) {
    throw new Error(`Lab visual cases failed at ${width}px (${layout})`, {
      cause: error,
    });
  }
}
