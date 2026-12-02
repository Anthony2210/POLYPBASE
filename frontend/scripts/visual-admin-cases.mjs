/** Capture Administration states for the authenticated Aquarium de Paris demo. */
export async function captureAdminCases({ page, go, capture, width }) {
  if (width !== 1440 && width !== 1024) return;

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
    page.locator('.admin-flow-step[aria-controls="admin-inventory"]'),
  );
  const addMember = page.locator('#admin-accounts .admin-primary-action');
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

  const activeBox = '.box-inventory-row[aria-label^="DEMO-VOL-0001,"]';
  await page.mouse.move(0, 0);
  await go('/administration/box-inventory', activeBox);
  await capture('admin-inventory');
  const row = page.locator(activeBox);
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
      page.locator('.box-inventory-row[aria-label^="CAN-1.001-LAB,"]'),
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
  await page.locator('.species-admin-actions .primary-button').click();
  await recordDialog('admin-species-add', '.species-form-dialog');
  // Open the existing species without submitting a WoRMS search or following an external link.
  await page
    .locator('.species-catalog-list')
    .getByRole('link', { name: /^Chrysaora colorata(?: \(CCO\))?$/ })
    .click();
  await page.locator('.species-sheet-identity h2').waitFor();
  await capture('admin-species-detail');
  await page.locator('.species-action-stack .secondary-button').click();
  await recordDialog('admin-species-identification', '.species-form-dialog');
  // The standard seed has no verified species-code evidence for a new strain.
  await page
    .locator('.species-action-stack .primary-button:disabled')
    .waitFor();

  const locationTable = '.lab-location-table';
  await go('/administration/laboratory', `${locationTable} tbody tr`);
  await capture('admin-locations');
  await page.locator('#admin-environment .admin-primary-action').click();
  await recordDialog('admin-locations-add', '.lab-location-modal');
  const location = page
    .locator(`${locationTable} tbody tr`)
    .filter({ hasText: 'Demo Volume 15 C' });
  await location.locator('.lab-location-action:not(.is-danger)').click();
  const editRow = page.locator('.lab-location-edit-row');
  await editRow.waitFor();
  await page.mouse.move(0, 0);
  await capture('admin-locations-inline-edit');
  await editRow.locator('.lab-location-row-actions .secondary-button').click();
  await location.locator('.lab-location-action.is-danger').click();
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
  await page.locator('#admin-transfers .admin-primary-action').click();
  await recordDialog('admin-exchanges-send', '.lab-location-modal');

  const auditBox =
    '#admin-history .box-tracking-preview-link[href="/boxes/AAU-1.002-ATL"]';
  await go('/administration/history', auditBox);
  await capture('admin-audit');
  // Hover opens a read-only preview; clicking the link would log another box access.
  await page.locator(auditBox).first().hover();
  await page.locator('.box-tracking-preview .bio-trend-svg').waitFor();
  await capture('admin-audit-box-preview');
  await page.keyboard.press('Escape');
  await page.mouse.move(0, 0);
  await page.locator('.box-tracking-preview').waitFor({ state: 'hidden' });
}
