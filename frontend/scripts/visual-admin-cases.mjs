async function verifyAuditFilters(page) {
  const journal = page.locator('#admin-history');
  const trigger = journal.getByRole('button', { name: 'Type', exact: true });
  await trigger.click();
  const group = page.getByRole('dialog', { name: 'Type', exact: true });
  await group.waitFor();
  const buttons = group.getByRole('button');
  const selected = group.locator('button[aria-pressed="true"]');
  const available = group.locator('button[aria-pressed="false"]').first();
  const height = await buttons.evaluateAll((controls) =>
    controls.map((button) => button.getBoundingClientRect().height),
  );
  if (
    !height.length ||
    height.some((value) => value < 24 || value !== height[0])
  ) {
    throw new Error(
      `Audit type shortcut targets are not uniform or at least 24px: ${height.join(', ')}`,
    );
  }
  const expectBackground = async (control, variable) => {
    const matches = await control.evaluate((button, token) => {
      const sample = document.createElement('span');
      sample.style.backgroundColor = `var(${token})`;
      sample.hidden = true;
      button.append(sample);
      const expected = getComputedStyle(sample).backgroundColor;
      sample.remove();
      return getComputedStyle(button).backgroundColor === expected;
    }, variable);
    if (!matches)
      throw new Error(`Audit type shortcut did not use ${variable}`);
  };
  await selected.evaluate((button) => button.blur());
  await page.mouse.move(0, 0);
  await expectBackground(selected, '--color-primary-soft');
  await selected.hover();
  await expectBackground(selected, '--color-surface-subtle');
  await available.hover();
  await expectBackground(available, '--color-surface-subtle');
  await available.press('Shift+Tab');
  await page.keyboard.press('Tab');
  await available.and(page.locator(':focus-visible')).waitFor();
  await expectBackground(available, '--color-surface-subtle');
  const focusBorder = await available.evaluate((button) => {
    const sample = document.createElement('span');
    sample.style.borderColor = 'var(--color-line)';
    sample.style.borderStyle = 'solid';
    sample.hidden = true;
    button.append(sample);
    const expected = getComputedStyle(sample).borderTopColor;
    sample.remove();
    return getComputedStyle(button).borderTopColor === expected;
  });
  if (!focusBorder)
    throw new Error('Audit type shortcut focus border is missing');
  await available.blur();
  await trigger.click();
  await group.waitFor({ state: 'detached' });
}

/** Capture Administration states for the authenticated Aquarium de Paris demo. */
export async function captureAdminCases({ page, go, capture, width }) {
  if (width !== 1440) return;

  const recordDialog = async (name, selector, ready = selector) => {
    await page.locator(ready).first().waitFor();
    await page.mouse.move(0, 0);
    await capture(name);
    await page.keyboard.press('Escape');
    await page.locator(selector).waitFor({ state: 'hidden' });
  };

  async function captureInteraction(name, control, hoverTarget = control) {
    await hoverTarget.hover();
    await capture(`${name}-hover`);
    await page.mouse.move(0, 0);
    // Tab back onto the real control so Chromium applies :focus-visible.
    await control.press('Shift+Tab');
    await page.keyboard.press('Tab');
    await control.and(page.locator(':focus-visible')).waitFor();
    await capture(`${name}-focus`);
    await control.blur();
  }

  await page.mouse.move(0, 0);
  await go('/administration/team', '#admin-accounts .member-table tbody tr');
  await page.locator('.account-invitations > p.muted').waitFor();
  await capture('admin-team');
  await captureInteraction(
    'admin-tab',
    page.locator('nav a[href="/administration/box-inventory"]'),
  );
  const addMember = page.locator('#admin-accounts').getByRole('button', {
    name: 'Nouvel accès',
    exact: true,
  });
  await captureInteraction('admin-button', addMember);
  await addMember.click();
  await recordDialog('admin-team-add-member', '.admin-action-panel');

  await page
    .getByRole('row')
    .filter({ hasText: 'demo_lab@example.test' })
    .locator('.row-action-menu-trigger')
    .click();
  await page.getByRole('menuitem', { name: 'Désactiver', exact: true }).click();
  await recordDialog('admin-team-deactivate-member', '.confirm-action-modal');

  const activeBoxCode = 'DEMO-VOL-0001';
  await page.mouse.move(0, 0);
  await go('/administration/box-inventory', '.box-inventory-row');
  await capture('admin-inventory');
  const row = page
    .locator('.box-inventory-row')
    .filter({ hasText: activeBoxCode })
    .first();
  await row.waitFor();
  const rowAction = row.locator('.row-action-menu-trigger');
  await captureInteraction(
    'admin-inventory-row',
    rowAction,
    row.locator('.box-inventory-counts'),
  );
  for (const [name, box] of [
    ['admin-inventory-deactivate', row],
    [
      'admin-inventory-reactivate',
      page
        .locator('.box-inventory-row')
        .filter({ hasText: 'CAN-1.001-LAB' })
        .first(),
    ],
  ]) {
    await box.locator('.row-action-menu-trigger').click();
    // Active and inactive inventory rows each have exactly one lifecycle action.
    await page.getByRole('menu').getByRole('menuitem').click();
    await recordDialog(name, '.box-lifecycle-modal');
  }

  await go(
    '/administration/species-strains',
    '.species-catalog-list .species-list-name',
  );
  await capture('admin-species');
  await page
    .locator('#admin-species')
    .getByRole('button', {
      name: 'Nouvelle espèce',
      exact: true,
    })
    .click();
  await recordDialog('admin-species-add', '.species-form-dialog');
  // Open the existing species without submitting a WoRMS search or following an external link.
  await page
    .locator('.species-catalog-list')
    .getByRole('link', { name: /^Chrysaora colorata(?: \(CCO\))?$/ })
    .click();
  const species = page.locator('.species-page');
  await species
    .getByRole('heading', { level: 1, name: 'Chrysaora colorata', exact: true })
    .waitFor();
  await capture('admin-species-detail');
  const speciesMenu = species.getByRole('button', {
    name: 'Plus d’actions Chrysaora colorata',
    exact: true,
  });
  await speciesMenu.click();
  await page
    .getByRole('menuitem', { name: 'Modifier le nom', exact: true })
    .click();
  await recordDialog('admin-species-identification', '.species-form-dialog');
  // The standard seed has no verified species-code evidence for a new strain.
  await species
    .getByRole('button', { name: 'Ajouter une souche', exact: true })
    .and(page.locator(':disabled'))
    .waitFor();

  const locationTable = '.lab-location-table';
  await go('/administration/laboratory', `${locationTable} tbody tr`);
  await capture('admin-locations');
  await page
    .locator('#admin-environment')
    .getByRole('button', {
      name: 'Ajouter un emplacement',
      exact: true,
    })
    .click();
  await recordDialog('admin-locations-add', '.lab-location-modal');
  const location = page
    .locator(`${locationTable} tbody tr`)
    .filter({ hasText: 'Demo Volume 15 C' });
  const locationActions = location.locator('.row-action-menu-trigger');
  await locationActions.click();
  await page.getByRole('menuitem', { name: 'Modifier', exact: true }).click();
  const editRow = page.locator('.lab-location-edit-row');
  await editRow.waitFor();
  await page.mouse.move(0, 0);
  await capture('admin-locations-inline-edit');
  await editRow.locator('.lab-location-row-actions .secondary-button').click();
  await locationActions.click();
  await page.getByRole('menuitem', { name: 'Supprimer', exact: true }).click();
  const deleteLocation = '.lab-location-delete-modal';
  await recordDialog(
    'admin-locations-delete-blocked',
    deleteLocation,
    `${deleteLocation}:not([aria-busy="true"]) .lab-location-delete-status > p:not([role])`,
  );

  const emptyExchanges =
    '.exchange-list[aria-busy="false"] .box-inventory-empty:not([role])';
  await go('/administration/transfers', `#admin-transfers ${emptyExchanges}`);
  await page.locator(`#admin-receipts ${emptyExchanges}`).waitFor();
  await capture('admin-exchanges');
  await page
    .locator('#admin-transfers')
    .getByRole('button', {
      name: 'Envoyer',
      exact: true,
    })
    .click();
  await recordDialog('admin-exchanges-send', '.lab-location-modal');

  const auditBox = '#admin-history a[href="/boxes/AAU-1.002-ATL"]';
  await go('/administration/history', auditBox);
  await capture('admin-audit');
  // The current journal renders an entity link, not an inventory preview.
  await page.locator(auditBox).first().hover();
  await capture('admin-audit-box-link-hover');
  await page.mouse.move(0, 0);
  await verifyAuditFilters(page);

  await go(
    '/administration/settings',
    '#institution-settings-temperature_watch_threshold_c',
  );
  await capture('admin-settings');
}
